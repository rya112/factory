// Scripted engine for the gateway tests (plan 002, section 4). Lives in src/ so its type is
// checked with the interface, but nothing in production constructs it.

import { type EngineEvent, type EngineRequest, type EngineResult, type ModelEngine, ZERO_USAGE } from './engine.ts';

export interface FakeOutcome extends Partial<Omit<EngineResult, 'durationMs'>> {
  /** Events emitted before the result (transcript). */
  events?: EngineEvent[];
  /** Throw instead of returning (simulates a crash of the engine). */
  throws?: string;
  /** Wait before answering (concurrency tests). */
  delayMs?: number;
}

export class FakeEngine implements ModelEngine {
  readonly requests: EngineRequest[] = [];
  readonly #script: (req: EngineRequest) => FakeOutcome;

  constructor(script: FakeOutcome | ((req: EngineRequest) => FakeOutcome) = {}) {
    this.#script = typeof script === 'function' ? script : () => script;
  }

  async run(req: EngineRequest, onEvent: (e: EngineEvent) => Promise<void> | void): Promise<EngineResult> {
    this.requests.push(req);
    const o = this.#script(req);
    if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
    for (const e of o.events ?? []) await onEvent(e);
    if (o.throws) throw new Error(o.throws);
    return {
      status: o.status ?? 'ok',
      output: o.output,
      costUsd: o.costUsd ?? 0.001,
      turns: o.turns ?? 1,
      usage: o.usage ?? { ...ZERO_USAGE },
      durationMs: 1,
      ...(o.error ? { error: o.error } : {}),
      // Questions only reach the result when the request offered the tool, as with the SDK.
      ...(o.questions && req.operatorQuestions ? { questions: o.questions.slice(0, req.operatorQuestions.max) } : {}),
    };
  }
}
