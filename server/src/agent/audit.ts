// Audit trail (spec RNF2; plan 002, RQ-10, RQ-11). Insert only: this module has no update or
// delete, and the database refuses them anyway (trigger in 0002_agent.sql). The only removal is
// the retention job (src/jobs/retention.ts).

import type pg from 'pg';
import { maskDeep } from './masking.ts';

export type Actor = 'agent' | 'system' | 'operator';

export interface AuditEvent {
  actor: Actor;
  /** Dotted name, e.g. agent.run.finished. */
  action: string;
  repo?: string | null;
  subject?: string | null;
  runId?: string | null;
  details?: Record<string, unknown>;
}

/** Anything that can run a query: a pool or a client inside a transaction. */
export type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>;

export async function recordAudit(db: Queryable, e: AuditEvent): Promise<void> {
  await db.query('INSERT INTO audit_events (actor, action, repo, subject, run_id, details) VALUES ($1, $2, $3, $4, $5, $6)', [
    e.actor,
    e.action,
    e.repo ?? null,
    e.subject ?? null,
    e.runId ?? null,
    toJson(maskDeep(e.details ?? {})),
  ]);
}

/** JSON for a jsonb parameter: \u0000 is not accepted by Postgres and is dropped. */
export function toJson(value: unknown): string {
  return JSON.stringify(value ?? null).replace(/\\u0000/g, '');
}
