// Where the gateway records runs (spec RNF1, RNF2; plan 002, RQ-7, RQ-10, RQ-12).
// The Postgres ledger (budget reservation, agent_runs, audit, transcripts) arrives in the second PR
// of plan 002. MemoryLedger keeps everything in memory: used by the tests and by agent:smoke.

import { randomUUID } from 'node:crypto';
import type { EngineEvent, EngineUsage } from './engine/engine.ts';
import type { Level } from './permissions.ts';

export interface RunIdentity {
  task: string;
  promptVersion: number;
  model: string;
  level: Level;
  /** owner/name of the repository, when the run is about one. */
  repo?: string;
  /** Issue or pull request, e.g. "#42". */
  subject?: string;
}

export interface RunStart extends RunIdentity {
  /** Task ceiling reserved against the period budgets until the run finishes. */
  ceilingUsd: number;
}

/** Final status of a run, as returned by the gateway. */
export type RunStatus =
  | 'ok'
  | 'invalid_output'
  | 'max_turns'
  | 'error'
  | 'budget_exceeded'
  | 'not_configured'
  | 'write_level_unavailable'
  | 'invalid_input'
  | 'unknown_task';

export type RefusalStatus = Extract<
  RunStatus,
  'budget_exceeded' | 'not_configured' | 'write_level_unavailable' | 'invalid_input' | 'unknown_task'
>;

export interface RunFinish {
  status: Exclude<RunStatus, RefusalStatus>;
  costUsd: number;
  turns: number;
  usage: EngineUsage;
  durationMs: number;
  /** Validated output (status ok) or undefined. */
  output?: unknown;
  /** Masked reason (failed validation, SDK error...). */
  error?: string;
}

export type StartResult = { ok: true; runId: string } | { ok: false; runId: string; reason: 'budget_exceeded' };

export interface RunLedger {
  /** Checks the budgets and, if they allow it, records the run as running with its ceiling reserved. */
  start(run: RunStart): Promise<StartResult>;
  /** Records a run refused before it started. Returns its id. */
  refuse(run: Partial<RunIdentity> & { task: string }, status: RefusalStatus, reason: string): Promise<string>;
  /** Appends one (already masked) transcript event. */
  event(runId: string, e: EngineEvent): Promise<void>;
  finish(runId: string, result: RunFinish): Promise<void>;
}

export interface MemoryRun {
  id: string;
  identity: Partial<RunStart> & { task: string };
  status: RunStatus | 'running';
  reason?: string;
  result?: RunFinish;
  events: EngineEvent[];
}

/** In-memory ledger without budgets (tests, smoke). `refuseBudget` simulates an exhausted budget. */
export class MemoryLedger implements RunLedger {
  readonly runs = new Map<string, MemoryRun>();
  refuseBudget = false;

  async start(run: RunStart): Promise<StartResult> {
    const id = randomUUID();
    if (this.refuseBudget) {
      this.runs.set(id, { id, identity: run, status: 'budget_exceeded', reason: 'budget exceeded', events: [] });
      return { ok: false, runId: id, reason: 'budget_exceeded' };
    }
    this.runs.set(id, { id, identity: run, status: 'running', events: [] });
    return { ok: true, runId: id };
  }

  async refuse(run: Partial<RunIdentity> & { task: string }, status: RefusalStatus, reason: string): Promise<string> {
    const id = randomUUID();
    this.runs.set(id, { id, identity: run, status, reason, events: [] });
    return id;
  }

  async event(runId: string, e: EngineEvent): Promise<void> {
    this.get(runId).events.push(e);
  }

  async finish(runId: string, result: RunFinish): Promise<void> {
    const r = this.get(runId);
    r.status = result.status;
    r.result = result;
  }

  get(runId: string): MemoryRun {
    const r = this.runs.get(runId);
    if (!r) throw new Error(`unknown run ${runId}`);
    return r;
  }
}
