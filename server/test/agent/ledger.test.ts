// Postgres ledger: budget, runs, audit, transcripts, stale runs and retention (plan 002, PR 2).
// Real database (createTestDb); the engine is the scripted FakeEngine.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { TaskDefinition } from '../../src/agent/catalog/index.ts';
import type { BudgetLimits } from '../../src/agent/config.ts';
import { loadAgentConfig } from '../../src/agent/config.ts';
import { FakeEngine, type FakeOutcome } from '../../src/agent/engine/fake-engine.ts';
import { AgentGateway } from '../../src/agent/gateway.ts';
import { MAX_EVENT_BYTES, PgLedger } from '../../src/agent/pg-ledger.ts';
import { runRetention } from '../../src/jobs/retention.ts';
import { markStaleRuns } from '../../src/jobs/stale-runs.ts';
import { createTestDb, skipWithoutDb, type TestDb } from '../support/test-db.ts';

const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false };
const TASKS = {
  echo: {
    description: 'Test task at level none.',
    promptVersion: 1,
    variables: ['text'],
    model: 'claude-haiku-5-5',
    level: 'none',
    ceilingUsd: 5,
    maxTurns: 4,
    outputSchema: schema,
  },
} as const satisfies Record<string, TaskDefinition>;

const LIMITS: BudgetLimits = { repoDailyUsd: 20, globalMonthlyUsd: 300, timeZone: 'UTC' };
const SECRET = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');

let db: TestDb;

describe('PgLedger', { skip: skipWithoutDb }, () => {
  before(async () => {
    db = await createTestDb();
  });
  after(async () => {
    await db?.drop();
  });

  async function reset() {
    await db.pool.query('TRUNCATE agent_transcripts');
    // audit_events refuses TRUNCATE by design: purge through the retention path instead.
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('factory.retention', 'on', true)");
      await c.query('DELETE FROM audit_events');
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    await db.pool.query('DELETE FROM agent_runs');
  }

  function gateway(outcome: FakeOutcome = { output: { answer: 'ok' }, costUsd: 1 }, limits: BudgetLimits = LIMITS) {
    const engine = new FakeEngine(outcome);
    const g = new AgentGateway({ engine, ledger: new PgLedger(db.pool, limits), tasks: TASKS, templates: () => 'Echo {{text}}.' });
    return { engine, g };
  }

  async function insertRun(fields: { status: string; repo?: string | null; ceiling?: number; cost?: number | null; ago?: string }) {
    await db.pool.query(
      `INSERT INTO agent_runs (task, status, repo, ceiling_usd, cost_usd, started_at) VALUES ('echo', $1, $2, $3, $4, now() - $5::interval)`,
      [fields.status, fields.repo ?? null, fields.ceiling ?? 0, fields.cost ?? null, fields.ago ?? '0 seconds'],
    );
  }

  async function row(runId: string) {
    return (await db.pool.query('SELECT * FROM agent_runs WHERE id = $1', [runId])).rows[0];
  }

  async function audit(runId: string) {
    return (await db.pool.query('SELECT actor, action, details FROM audit_events WHERE run_id = $1 ORDER BY id', [runId])).rows;
  }

  describe('RQ-10, RQ-12: a run is recorded with cost, audit and masked transcript', () => {
    test('happy path', async () => {
      await reset();
      const { g } = gateway({
        output: { answer: `found ${SECRET}` },
        costUsd: 0.0123,
        turns: 3,
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheCreationTokens: 7 },
        events: [
          { kind: 'assistant', content: { text: `the token is ${SECRET}`, nul: 'a\u0000b' } },
          { kind: 'result', content: { subtype: 'success' } },
        ],
      });
      const r = await g.run({ task: 'echo', data: { text: `secret ${SECRET}` }, repo: 'o/r', subject: '#3' });
      assert.equal(r.status, 'ok');

      const run = await row(r.runId);
      assert.equal(run.status, 'ok');
      assert.equal(run.task, 'echo');
      assert.equal(run.prompt_version, 1);
      assert.equal(run.model, 'claude-haiku-5-5');
      assert.equal(run.level, 'none');
      assert.equal(run.repo, 'o/r');
      assert.equal(run.subject, '#3');
      assert.equal(Number(run.cost_usd), 0.0123);
      assert.equal(Number(run.ceiling_usd), 5);
      assert.equal(run.turns, 3);
      assert.equal(Number(run.input_tokens), 100);
      assert.equal(Number(run.cache_creation_tokens), 7);
      assert.ok(run.finished_at);

      const events = await audit(r.runId);
      assert.deepEqual(
        events.map((e) => [e.actor, e.action]),
        [['agent', 'agent.run.finished']],
      );
      assert.equal(events[0].details.status, 'ok');
      assert.equal(events[0].details.promptVersion, 1);

      const transcript = (await db.pool.query('SELECT kind, content FROM agent_transcripts WHERE run_id = $1 ORDER BY id', [r.runId])).rows;
      assert.deepEqual(
        transcript.map((t) => t.kind),
        ['assistant', 'result'],
      );
      const everything = JSON.stringify({ run, events, transcript });
      assert.ok(!everything.includes(SECRET), 'secret stored');
      assert.match(everything, /\[masked:github-token\]/);
    });

    test('a refusal before the run (not_configured) is recorded', async () => {
      await reset();
      const g = new AgentGateway({
        engine: undefined,
        ledger: new PgLedger(db.pool, LIMITS),
        tasks: TASKS,
        templates: () => 'Echo {{text}}.',
      });
      const r = await g.run({ task: 'echo', data: { text: 'x' }, repo: 'o/r' });
      assert.equal(r.status, 'not_configured');
      const run = await row(r.runId);
      assert.equal(run.status, 'not_configured');
      assert.equal(Number(run.cost_usd), 0);
      assert.deepEqual(
        (await audit(r.runId)).map((e) => e.action),
        ['agent.run.refused'],
      );
    });

    test('huge transcript events are stored truncated', async () => {
      await reset();
      const { g } = gateway({ output: { answer: 'ok' }, events: [{ kind: 'user', content: { text: 'x'.repeat(MAX_EVENT_BYTES + 10) } }] });
      const r = await g.run({ task: 'echo', data: { text: 'x' } });
      const t = (await db.pool.query('SELECT content FROM agent_transcripts WHERE run_id = $1', [r.runId])).rows[0];
      assert.equal(t.content.truncated, true);
    });

    test('RQ-8: safety ceiling reached → error, real cost recorded', async () => {
      await reset();
      const { g } = gateway({ status: 'max_budget', costUsd: 10.02, error: 'max_budget_usd reached' });
      const r = await g.run({ task: 'echo', data: { text: 'x' }, repo: 'o/r' });
      assert.equal(r.status, 'error');
      const run = await row(r.runId);
      assert.equal(Number(run.cost_usd), 10.02);
      assert.match(run.error, /max_budget_usd/);
    });
  });

  describe('RQ-7: budget checked before the run', () => {
    test('repository daily limit: refused, recorded, engine not called', async () => {
      await reset();
      await insertRun({ status: 'ok', repo: 'o/r', cost: 16 });
      const { g, engine } = gateway();
      const r = await g.run({ task: 'echo', data: { text: 'x' }, repo: 'o/r' });
      assert.equal(r.status, 'budget_exceeded');
      assert.equal(engine.requests.length, 0);
      const run = await row(r.runId);
      assert.equal(run.status, 'budget_exceeded');
      assert.match(run.error, /repository daily budget/);
      const events = await audit(r.runId);
      assert.equal(events[0]?.action, 'agent.run.refused');
      assert.equal(events[0]?.details.status, 'budget_exceeded');
    });

    test('the limit is per repository; another repository still runs', async () => {
      await reset();
      await insertRun({ status: 'ok', repo: 'o/r', cost: 16 });
      const { g } = gateway();
      assert.equal((await g.run({ task: 'echo', data: { text: 'x' }, repo: 'o/other' })).status, 'ok');
    });

    test('exactly at the limit is allowed', async () => {
      await reset();
      await insertRun({ status: 'ok', repo: 'o/r', cost: 15 });
      const { g } = gateway();
      assert.equal((await g.run({ task: 'echo', data: { text: 'x' }, repo: 'o/r' })).status, 'ok');
    });

    test('yesterday does not count for the day, but counts for the month', async () => {
      await reset();
      await insertRun({ status: 'ok', repo: 'o/r', cost: 19, ago: '2 days' });
      const day = gateway();
      assert.equal((await day.g.run({ task: 'echo', data: { text: 'x' }, repo: 'o/r' })).status, 'ok');

      await reset();
      // Within the same month only when today is not day 1-2; otherwise use 0 days: still same month.
      const monthStart = new Date();
      const agoDays = Math.min(monthStart.getUTCDate() - 1, 2);
      await insertRun({ status: 'ok', repo: 'o/r', cost: 296, ago: `${agoDays} days` });
      const month = gateway();
      const r = await month.g.run({ task: 'echo', data: { text: 'x' }, repo: 'o/r' });
      assert.equal(r.status, 'budget_exceeded');
      assert.match((await row(r.runId)).error, /global monthly budget/);
    });

    test('runs from a previous month do not count', async () => {
      await reset();
      await insertRun({ status: 'ok', cost: 299, ago: '40 days' });
      const { g } = gateway();
      assert.equal((await g.run({ task: 'echo', data: { text: 'x' } })).status, 'ok');
    });

    test('running and abandoned runs count their reserved ceiling', async () => {
      await reset();
      await insertRun({ status: 'running', repo: 'o/r', ceiling: 10 });
      await insertRun({ status: 'abandoned', repo: 'o/r', ceiling: 6, cost: null });
      const { g } = gateway();
      assert.equal((await g.run({ task: 'echo', data: { text: 'x' }, repo: 'o/r' })).status, 'budget_exceeded');
    });

    test('refused runs cost nothing', async () => {
      await reset();
      await insertRun({ status: 'budget_exceeded', repo: 'o/r', ceiling: 15, cost: 0 });
      await insertRun({ status: 'not_configured', repo: 'o/r', cost: 0 });
      const { g } = gateway();
      assert.equal((await g.run({ task: 'echo', data: { text: 'x' }, repo: 'o/r' })).status, 'ok');
    });

    test('race: 5 simultaneous runs with balance for 2 → exactly 2 run', async () => {
      await reset();
      await insertRun({ status: 'ok', repo: 'o/r', cost: 10 });
      const { g, engine } = gateway({ output: { answer: 'ok' }, costUsd: 5, delayMs: 300 });
      const results = await Promise.all(Array.from({ length: 5 }, () => g.run({ task: 'echo', data: { text: 'x' }, repo: 'o/r' })));
      const statuses = results.map((r) => r.status).sort();
      assert.deepEqual(statuses, ['budget_exceeded', 'budget_exceeded', 'budget_exceeded', 'ok', 'ok']);
      assert.equal(engine.requests.length, 2);
      const counts = (
        await db.pool.query("SELECT status, count(*)::int AS n FROM agent_runs WHERE repo = 'o/r' GROUP BY status ORDER BY status")
      ).rows;
      assert.deepEqual(counts, [
        { status: 'budget_exceeded', n: 3 },
        { status: 'ok', n: 3 },
      ]);
    });
  });

  describe('RQ-9: stale runs', () => {
    test('a running run past the maximum time is marked abandoned and audited', async () => {
      await reset();
      await insertRun({ status: 'running', repo: 'o/r', ceiling: 5, ago: '2 hours' });
      await insertRun({ status: 'running', repo: 'o/r', ceiling: 5, ago: '1 minute' });
      const ids = await markStaleRuns(db.pool);
      assert.equal(ids.length, 1);
      const run = await row(ids[0] as string);
      assert.equal(run.status, 'abandoned');
      assert.ok(run.finished_at);
      assert.deepEqual(
        (await audit(ids[0] as string)).map((e) => e.action),
        ['agent.run.abandoned'],
      );
      const still = (await db.pool.query("SELECT count(*)::int AS n FROM agent_runs WHERE status = 'running'")).rows[0];
      assert.equal(still.n, 1);
    });

    test('an abandoned run still counts its ceiling (5 reserved + 11 spent + 5 > 20)', async () => {
      await reset();
      await insertRun({ status: 'abandoned', repo: 'o/r', ceiling: 5 });
      await insertRun({ status: 'ok', repo: 'o/r', cost: 11 });
      const { g } = gateway();
      assert.equal((await g.run({ task: 'echo', data: { text: 'x' }, repo: 'o/r' })).status, 'budget_exceeded');
    });

    test('a run marked abandoned that finishes later gets its real result', async () => {
      await reset();
      const ledger = new PgLedger(db.pool, LIMITS);
      const s = await ledger.start({ task: 'echo', promptVersion: 1, model: 'm', level: 'none', ceilingUsd: 1 });
      assert.ok(s.ok);
      await db.pool.query("UPDATE agent_runs SET status = 'abandoned' WHERE id = $1", [s.runId]);
      await ledger.finish(s.runId, {
        status: 'ok',
        costUsd: 0.5,
        turns: 1,
        durationMs: 10,
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
        output: { answer: 'late' },
      });
      assert.equal((await row(s.runId)).status, 'ok');
    });
  });

  describe('RQ-11: audit is append-only in the database', () => {
    test('UPDATE, DELETE and TRUNCATE are refused', async () => {
      await reset();
      await db.pool.query("INSERT INTO audit_events (actor, action) VALUES ('system', 'test.event')");
      await assert.rejects(db.pool.query("UPDATE audit_events SET action = 'tampered'"), /append-only/);
      await assert.rejects(db.pool.query('DELETE FROM audit_events'), /append-only/);
      await assert.rejects(db.pool.query('TRUNCATE audit_events'), /append-only/);
      const n = (await db.pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'test.event'")).rows[0];
      assert.equal(n.n, 1);
    });

    test('UPDATE stays refused even with factory.retention on (only DELETE is allowed, for retention)', async () => {
      const c = await db.pool.connect();
      try {
        await c.query("SELECT set_config('factory.retention', 'on', false)");
        await assert.rejects(c.query("UPDATE audit_events SET action = 'tampered'"), /append-only/);
      } finally {
        await c.query("SELECT set_config('factory.retention', 'off', false)");
        c.release();
      }
    });
  });

  describe('RQ-12: retention', () => {
    test('removes only expired audit events and transcripts, and audits itself', async () => {
      await reset();
      const ledger = new PgLedger(db.pool, LIMITS);
      const s = await ledger.start({ task: 'echo', promptVersion: 1, model: 'm', level: 'none', ceilingUsd: 1 });
      assert.ok(s.ok);
      await db.pool.query(
        `INSERT INTO audit_events (actor, action, at) VALUES ('system', 'old', now() - interval '400 days'), ('system', 'recent', now() - interval '300 days')`,
      );
      await db.pool.query(
        `INSERT INTO agent_transcripts (run_id, kind, content, at) VALUES ($1, 'old', '{}', now() - interval '100 days'), ($1, 'recent', '{}', now() - interval '10 days')`,
        [s.runId],
      );
      const purged = await runRetention(db.pool, loadAgentConfig({}).retention);
      assert.deepEqual(purged, { auditEvents: 1, transcripts: 1, webhookDeliveries: 0, auth: 0 });
      const actions = (await db.pool.query('SELECT action FROM audit_events ORDER BY id')).rows.map((r) => r.action);
      assert.deepEqual(actions, ['recent', 'retention.purged']);
      const kinds = (await db.pool.query('SELECT kind FROM agent_transcripts')).rows.map((r) => r.kind);
      assert.deepEqual(kinds, ['recent']);
    });

    test('after the retention transaction, deletes are refused again', async () => {
      await runRetention(db.pool, { audit: 365, transcripts: 90 });
      await assert.rejects(db.pool.query('DELETE FROM audit_events'), /append-only/);
    });
  });
});
