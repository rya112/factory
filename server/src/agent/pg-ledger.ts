// Postgres ledger of the gateway (plan 002, RQ-7, RQ-10, RQ-12): budget reservation, agent_runs,
// audit events and masked transcripts. The gateway masks transcript events before calling event().

import type pg from 'pg';
import { recordAudit, toJson } from './audit.ts';
import { BUDGET_LOCK_ID, decide, periodSpend } from './budget.ts';
import type { BudgetLimits } from './config.ts';
import type { EngineEvent } from './engine/engine.ts';
import type { RefusalStatus, RunFinish, RunIdentity, RunLedger, RunStart, StartResult } from './ledger.ts';

/** Larger transcript events are stored as a truncated preview (tool results can be huge). */
export const MAX_EVENT_BYTES = 256 * 1024;

async function inTransaction<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

export class PgLedger implements RunLedger {
  readonly #pool: pg.Pool;
  readonly #limits: BudgetLimits;

  constructor(pool: pg.Pool, limits: BudgetLimits) {
    this.#pool = pool;
    this.#limits = limits;
  }

  async start(run: RunStart): Promise<StartResult> {
    return inTransaction(this.#pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [BUDGET_LOCK_ID]);
      const spend = await periodSpend(c, run.repo, this.#limits.timeZone);
      const decision = decide(spend, run.ceilingUsd, this.#limits, run.repo);
      const status = decision.ok ? 'running' : 'budget_exceeded';
      const r = await c.query<{ id: string }>(
        `INSERT INTO agent_runs (task, prompt_version, model, level, repo, subject, status, ceiling_usd, cost_usd, error, finished_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $7 = 'running' THEN NULL ELSE now() END)
         RETURNING id`,
        [
          run.task,
          run.promptVersion,
          run.model,
          run.level,
          run.repo ?? null,
          run.subject ?? null,
          status,
          run.ceilingUsd,
          decision.ok ? null : 0,
          decision.ok ? null : decision.reason,
        ],
      );
      const runId = r.rows[0]?.id as string;
      if (decision.ok) return { ok: true, runId };
      await recordAudit(c, {
        actor: 'system',
        action: 'agent.run.refused',
        repo: run.repo,
        subject: run.subject,
        runId,
        details: { task: run.task, status, reason: decision.reason, spend, ceilingUsd: run.ceilingUsd },
      });
      return { ok: false, runId, reason: 'budget_exceeded' };
    });
  }

  async refuse(run: Partial<RunIdentity> & { task: string }, status: RefusalStatus, reason: string): Promise<string> {
    return inTransaction(this.#pool, async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO agent_runs (task, prompt_version, model, level, repo, subject, status, cost_usd, error, finished_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, now()) RETURNING id`,
        [run.task, run.promptVersion ?? null, run.model ?? null, run.level ?? null, run.repo ?? null, run.subject ?? null, status, reason],
      );
      const runId = r.rows[0]?.id as string;
      await recordAudit(c, {
        actor: 'system',
        action: 'agent.run.refused',
        repo: run.repo,
        subject: run.subject,
        runId,
        details: { task: run.task, status, reason },
      });
      return runId;
    });
  }

  async event(runId: string, e: EngineEvent): Promise<void> {
    let content = toJson(e.content);
    if (Buffer.byteLength(content, 'utf8') > MAX_EVENT_BYTES) {
      content = toJson({ truncated: true, bytes: Buffer.byteLength(content, 'utf8'), preview: content.slice(0, 4096) });
    }
    await this.#pool.query('INSERT INTO agent_transcripts (run_id, kind, content) VALUES ($1, $2, $3)', [
      runId,
      e.kind.slice(0, 100),
      content,
    ]);
  }

  async finish(runId: string, f: RunFinish): Promise<void> {
    await inTransaction(this.#pool, async (c) => {
      // 'abandoned' is accepted: a run marked stale that still finishes gets its real result.
      const r = await c.query<{ task: string; prompt_version: number; model: string; repo: string | null; subject: string | null }>(
        `UPDATE agent_runs SET status = $2, cost_usd = $3, input_tokens = $4, output_tokens = $5, cache_read_tokens = $6,
                cache_creation_tokens = $7, turns = $8, duration_ms = $9, error = $10, finished_at = now()
         WHERE id = $1 AND status IN ('running', 'abandoned')
         RETURNING task, prompt_version, model, repo, subject`,
        [
          runId,
          f.status,
          f.costUsd,
          f.usage.inputTokens,
          f.usage.outputTokens,
          f.usage.cacheReadTokens,
          f.usage.cacheCreationTokens,
          f.turns,
          Math.round(f.durationMs),
          f.error ?? null,
        ],
      );
      const row = r.rows[0];
      if (!row) throw new Error(`run ${runId} is not running`);
      await recordAudit(c, {
        actor: 'agent',
        action: 'agent.run.finished',
        repo: row.repo,
        subject: row.subject,
        runId,
        details: {
          task: row.task,
          promptVersion: row.prompt_version,
          model: row.model,
          status: f.status,
          costUsd: f.costUsd,
          turns: f.turns,
          usage: f.usage,
          ...(f.status === 'ok' ? { output: f.output } : {}),
          ...(f.error ? { error: f.error } : {}),
        },
      });
    });
  }
}
