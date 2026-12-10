// AgentGateway: the single entry point for AI in the Factory (spec RNF2; plan 002, RQ-1).
//
// The caller gives a task id from the catalog and the task's data, never a prompt. The gateway
//   1. checks the task and its level (write is refused until its container executor exists, RQ-6);
//   2. checks that an API key is configured (RQ-14);
//   3. masks the data and builds the prompt (RQ-3, RQ-13);
//   4. reserves the budget through the ledger (RQ-7);
//   5. runs the engine, recording the masked transcript (RQ-12);
//   6. validates the output against the task's JSON Schema (D-4);
//   7. records the result (RQ-10).
// It never throws because of the model: the returned status says what happened.

import { Ajv, type ValidateFunction } from 'ajv';
import { TASKS, type TaskDefinition, type TaskId } from './catalog/index.ts';
import type { EngineResult, ModelEngine, OperatorQuestion } from './engine/engine.ts';
import type { RefusalStatus, RunFinish, RunIdentity, RunLedger, RunStatus } from './ledger.ts';
import { mask, maskDeep } from './masking.ts';
import { buildPrompt, loadTemplate, PromptError } from './prompt.ts';

/** Hard stop of the SDK per run, as a multiple of the task ceiling (decision 37). */
export const SAFETY_CEILING_FACTOR = 2;
/** Wall-clock limit of one run. */
export const RUN_TIMEOUT_MS = 20 * 60 * 1000;
/** Upper bound for the data of one run (characters, all blocks together). */
export const MAX_DATA_CHARS = 400_000;

type Catalog = Record<string, TaskDefinition>;

export type RunInput<C extends Catalog, T extends keyof C & string> = {
  task: T;
  data: Record<C[T]['variables'][number], string>;
  /** owner/name, when the run is about a repository. */
  repo?: string;
  /** Issue or pull request, e.g. "#42". */
  subject?: string;
  /** Repository checkout (read level only). */
  workdir?: string;
  /**
   * Tasks that declare askOperator: false withholds the tool for this run (e.g. the plan already
   * used its rounds of questions). It can only take the tool away, never add it to another task.
   */
  allowQuestions?: boolean;
};

export interface RunOutcome {
  runId: string;
  status: RunStatus;
  output?: unknown;
  costUsd: number;
  /** Masked, short. */
  error?: string;
  /** Questions recorded by ask_operator (masked); only for tasks that declare it. */
  questions?: OperatorQuestion[];
}

export interface GatewayDeps<C extends Catalog> {
  /** Undefined when ANTHROPIC_API_KEY is not set: every run is refused with not_configured. */
  engine: ModelEngine | undefined;
  ledger: RunLedger;
  /** Defaults to the production catalog. Tests pass their own (e.g. a write task). */
  tasks?: C;
  templates?: (id: string, version: number) => string;
}

export class AgentGateway<C extends Catalog = typeof TASKS> {
  readonly #engine: ModelEngine | undefined;
  readonly #ledger: RunLedger;
  readonly #tasks: C;
  readonly #templates: (id: string, version: number) => string;
  readonly #ajv = new Ajv({ allErrors: true, strict: true });
  readonly #validators = new Map<string, ValidateFunction>();

  constructor(deps: GatewayDeps<C>) {
    this.#engine = deps.engine;
    this.#ledger = deps.ledger;
    this.#tasks = (deps.tasks ?? TASKS) as C;
    this.#templates = deps.templates ?? loadTemplate;
  }

  async run<T extends keyof C & string>(input: RunInput<C, T>): Promise<RunOutcome> {
    const id = String(input.task);
    const where = { ...(input.repo ? { repo: input.repo } : {}), ...(input.subject ? { subject: input.subject } : {}) };

    // 1. Task and level.
    if (!Object.hasOwn(this.#tasks, id)) return this.#refuse({ task: id, ...where }, 'unknown_task', `unknown task: ${id}`);
    const task = this.#tasks[id] as TaskDefinition;
    const identity: RunIdentity = { task: id, promptVersion: task.promptVersion, model: task.model, level: task.level, ...where };
    if (task.level === 'write') return this.#refuse(identity, 'write_level_unavailable', 'write level requires the container executor');
    if (task.level === 'read' && !input.workdir) return this.#refuse(identity, 'invalid_input', 'read level requires a workdir');
    if (task.level === 'none' && input.workdir) return this.#refuse(identity, 'invalid_input', 'none level takes no workdir');

    // 2. Configured?
    const engine = this.#engine;
    if (!engine) return this.#refuse(identity, 'not_configured', 'ANTHROPIC_API_KEY is not set');

    // 3. Data: shape, size, masking, prompt.
    const data = (input.data ?? {}) as Record<string, unknown>;
    let prompt: { system: string; user: string };
    try {
      const size = Object.values(data).reduce<number>((n, v) => n + (typeof v === 'string' ? v.length : 0), 0);
      if (size > MAX_DATA_CHARS) throw new PromptError(`data too large (${size} characters, limit ${MAX_DATA_CHARS})`);
      const masked: Record<string, string> = {};
      for (const [k, v] of Object.entries(data)) {
        if (typeof v !== 'string') throw new PromptError(`data ${k} must be a string`);
        masked[k] = mask(v);
      }
      prompt = buildPrompt({ id, task, data: masked, template: this.#templates(task.prompt ?? id, task.promptVersion) });
    } catch (err) {
      if (err instanceof PromptError) return this.#refuse(identity, 'invalid_input', err.message);
      throw err;
    }
    const validate = this.#validator(id, task);

    // 4. Budget.
    const start = await this.#ledger.start({ ...identity, ceilingUsd: task.ceilingUsd });
    if (!start.ok) return { runId: start.runId, status: 'budget_exceeded', costUsd: 0, error: 'budget exceeded' };
    const runId = start.runId;

    // 5. Run. ask_operator only for tasks of the catalog that declare it.
    const questionsOffered = task.askOperator && input.allowQuestions !== false ? { max: task.askOperator.maxQuestions } : undefined;
    let result: EngineResult;
    try {
      result = await engine.run(
        {
          level: task.level,
          model: task.model,
          systemPrompt: prompt.system,
          userPrompt: prompt.user,
          maxTurns: task.maxTurns,
          ...(task.effort ? { effort: task.effort } : {}),
          maxBudgetUsd: task.ceilingUsd * SAFETY_CEILING_FACTOR,
          outputSchema: task.outputSchema,
          ...(input.workdir ? { cwd: input.workdir } : {}),
          timeoutMs: RUN_TIMEOUT_MS,
          ...(questionsOffered ? { operatorQuestions: questionsOffered } : {}),
        },
        (e) => this.#ledger.event(runId, maskDeep(e)),
      );
    } catch (err) {
      result = {
        status: 'error',
        costUsd: 0,
        turns: 0,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
        durationMs: 0,
        error: `engine failure: ${(err as Error).message}`,
      };
    }

    // 6. Validation and 7. record.
    const finish = this.#finish(result, validate);
    await this.#ledger.finish(runId, finish);
    const questions = questionsOffered
      ? (result.questions ?? []).slice(0, questionsOffered.max).map((q) => maskDeep(q) as OperatorQuestion)
      : undefined;
    return {
      runId,
      status: finish.status,
      costUsd: finish.costUsd,
      ...(finish.status === 'ok' ? { output: finish.output } : {}),
      ...(finish.error ? { error: finish.error } : {}),
      ...(questions ? { questions } : {}),
    };
  }

  #finish(r: EngineResult, validate: ValidateFunction): RunFinish {
    const base = { costUsd: r.costUsd, turns: r.turns, usage: r.usage, durationMs: r.durationMs };
    const error = r.error ? mask(r.error).slice(0, 1000) : undefined;
    switch (r.status) {
      case 'ok': {
        if (validate(r.output)) return { ...base, status: 'ok', output: maskDeep(r.output) };
        const why = (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ');
        return { ...base, status: 'invalid_output', error: mask(`output does not match the schema: ${why}`).slice(0, 1000) };
      }
      case 'no_output':
        return { ...base, status: 'invalid_output', error: error ?? 'no structured output' };
      case 'max_turns':
        return { ...base, status: 'max_turns', ...(error ? { error } : {}) };
      case 'max_budget':
        // Safety ceiling reached (decision 37): an error, never retried automatically.
        return { ...base, status: 'error', error: error ?? 'max_budget_usd reached' };
      default:
        return { ...base, status: 'error', error: error ?? 'error' };
    }
  }

  #validator(id: string, task: TaskDefinition): ValidateFunction {
    let v = this.#validators.get(id);
    if (!v) {
      v = this.#ajv.compile(task.outputSchema);
      this.#validators.set(id, v);
    }
    return v;
  }

  async #refuse(run: Partial<RunIdentity> & { task: string }, status: RefusalStatus, reason: string): Promise<RunOutcome> {
    const runId = await this.#ledger.refuse(run, status, mask(reason));
    return { runId, status, costUsd: 0, error: mask(reason) };
  }
}

/** The production gateway type: only catalog ids are accepted. */
export type ProductionGateway = AgentGateway<typeof TASKS>;
export type { TaskId };
