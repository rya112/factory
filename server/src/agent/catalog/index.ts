// Task catalog (spec RNF2, RNF8; plan 002, RQ-2). Every use of AI is one entry here: id, versioned
// prompt, the data variables it receives, default model, tool level and limits. The gateway only
// accepts ids from this object (TaskId), so a task cannot be assembled at the call site.
//
// New task: add a folder with vN.md, an entry below and a test; see "Receita de task" in CLAUDE.md.

import type { Effort } from '../engine/engine.ts';
import type { Level } from '../permissions.ts';

export interface TaskDefinition<V extends string = string> {
  /** What the task is for (shown in the interface, "where AI is used"). */
  description: string;
  /** Version of the prompt in use; the prompt file is `<id>/v<version>.md`. */
  promptVersion: number;
  /** Names of the data blocks the caller must provide (exactly these). */
  variables: readonly V[];
  model: string;
  /** Reasoning effort (cost lever, see "Receita de task de IA"). Undefined = model default. */
  effort?: Effort;
  level: Level;
  /** Cost ceiling per run in USD (checked before starting; RNF1). The SDK hard stop is 2x this (decision 37). */
  ceilingUsd: number;
  maxTurns: number;
  /** JSON Schema of the structured output. */
  outputSchema: Record<string, unknown>;
  /** Prompt folder when it is another task's (variants of one task with another model). Default: the id. */
  prompt?: string;
  /** Offers the ask_operator tool (decision 35), with at most this many questions per run. */
  askOperator?: { maxQuestions: number };
}

function defineTask<const V extends string>(t: TaskDefinition<V>): TaskDefinition<V> {
  return t;
}

const str = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const REQUIREMENT_ID = { type: 'string', pattern: '^RQ-[1-9][0-9]?$' };

/**
 * Output of the `plan` task (plan 005, section 4.2, D-3). Closed and limited: the Factory builds the
 * document from these fields and sanitizes every one (workflow/plan-document.ts). Fields that do not
 * apply to the status are empty.
 */
const PLAN_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['plan', 'waiting_for_operator', 'cannot_plan'] },
    summary: str(600),
    currentState: str(3000),
    alternatives: {
      type: 'array',
      maxItems: 4,
      items: {
        type: 'object',
        properties: { name: str(80, 1), pros: str(400), cons: str(400) },
        required: ['name', 'pros', 'cons'],
        additionalProperties: false,
      },
    },
    decision: {
      type: 'object',
      properties: { choice: str(80), reason: str(1000), adrRecommended: { type: 'boolean' } },
      required: ['choice', 'reason', 'adrRecommended'],
      additionalProperties: false,
    },
    requirements: {
      type: 'array',
      maxItems: 30,
      items: {
        type: 'object',
        properties: { id: REQUIREMENT_ID, text: str(400, 1) },
        required: ['id', 'text'],
        additionalProperties: false,
      },
    },
    risks: {
      type: 'array',
      maxItems: 10,
      items: {
        type: 'object',
        properties: { risk: str(300, 1), mitigation: str(300, 1) },
        required: ['risk', 'mitigation'],
        additionalProperties: false,
      },
    },
    security: str(1500),
    tests: {
      type: 'array',
      maxItems: 30,
      items: {
        type: 'object',
        properties: { requirement: REQUIREMENT_ID, how: str(300, 1) },
        required: ['requirement', 'how'],
        additionalProperties: false,
      },
    },
    acceptance: { type: 'array', maxItems: 15, items: str(300, 1) },
    rollback: str(800),
    sketch: {
      type: 'object',
      properties: {
        included: { type: 'boolean' },
        reason: str(300),
        kind: { type: 'string', enum: ['mermaid', 'pseudocode', 'none'] },
        content: str(4000),
      },
      required: ['included', 'reason', 'kind', 'content'],
      additionalProperties: false,
    },
    files: { type: 'array', maxItems: 40, items: str(200, 1) },
    cannotPlanReason: str(300),
  },
  required: [
    'status',
    'summary',
    'currentState',
    'alternatives',
    'decision',
    'requirements',
    'risks',
    'security',
    'tests',
    'acceptance',
    'rollback',
    'sketch',
    'files',
    'cannotPlanReason',
  ],
  additionalProperties: false,
} as const;

const PLAN_VARIABLES = [
  'issue',
  'body',
  'comments',
  'triage',
  'known_issues',
  'operator_answers',
  'language',
  'code',
  'current_plan',
  'review',
  'round',
] as const;

export const TASKS = {
  /** Proves the whole path (gateway, SDK, cost, validation) with the cheapest possible run. */
  diagnostic: defineTask({
    description: 'Health check of the AI path: echoes a token back as structured output.',
    promptVersion: 1,
    variables: ['token'],
    model: 'claude-haiku-5-5',
    level: 'none',
    ceilingUsd: 0.05,
    maxTurns: 3,
    outputSchema: {
      type: 'object',
      properties: {
        echo: { type: 'string', maxLength: 200 },
        status: { type: 'string', enum: ['ok'] },
      },
      required: ['echo', 'status'],
      additionalProperties: false,
    },
  }),
  /**
   * Triage of one issue (plan 004, RQ-8, D-6): Definition of Ready, duplicates, code areas, effort,
   * severity and sensitivity. Read level, in the read-only checkout of the default branch. The
   * output is short and closed: the Factory builds any public text from it (D-8).
   */
  triage: defineTask({
    description: 'Triage of an issue: checks the Definition of Ready against the code and lists the questions for the author.',
    promptVersion: 1,
    variables: ['issue', 'body', 'comments', 'definition_of_ready', 'known_issues', 'code'],
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    level: 'read',
    ceilingUsd: 0.4,
    maxTurns: 25,
    outputSchema: {
      type: 'object',
      properties: {
        issueType: { type: 'string', enum: ['Bug', 'Feature', 'Task'] },
        typeWasInferred: { type: 'boolean' },
        ready: { type: 'boolean' },
        missing: {
          type: 'array',
          maxItems: 6,
          items: {
            type: 'object',
            properties: {
              field: { type: 'string', minLength: 1, maxLength: 60 },
              question: { type: 'string', minLength: 1, maxLength: 300 },
            },
            required: ['field', 'question'],
            additionalProperties: false,
          },
        },
        duplicateOf: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
        possiblyFixedBy: { anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }] },
        effort: { type: 'string', enum: ['S', 'M', 'L'] },
        areas: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 200 } },
        severity: { anyOf: [{ type: 'string', enum: ['critical', 'high', 'medium', 'low'] }, { type: 'null' }] },
        sensitive: { type: 'boolean' },
        sensitiveReasons: { type: 'array', maxItems: 5, items: { type: 'string', minLength: 1, maxLength: 200 } },
        summary: { type: 'string', maxLength: 500 },
      },
      required: [
        'issueType',
        'typeWasInferred',
        'ready',
        'missing',
        'duplicateOf',
        'possiblyFixedBy',
        'effort',
        'areas',
        'severity',
        'sensitive',
        'sensitiveReasons',
        'summary',
      ],
      additionalProperties: false,
    },
  }),
  /**
   * Implementation plan of a ready issue (plan 005, RQ-8, D-3, D-4). Read level, in the read-only
   * checkout. May ask the operator (ask_operator, D-5); v2 also revises a plan after a review
   * (RQ-18, never with questions). The Factory builds and sanitizes the
   * document from the closed output; the model never writes the published text.
   */
  plan: defineTask({
    description: 'Implementation plan of a validated issue, read against the code, or a revision after a review; may ask the operator.',
    promptVersion: 2,
    variables: PLAN_VARIABLES,
    model: 'claude-sonnet-5-5',
    effort: 'high',
    level: 'read',
    ceilingUsd: 2,
    maxTurns: 40,
    outputSchema: PLAN_OUTPUT_SCHEMA,
    askOperator: { maxQuestions: 3 },
  }),
  /** The same plan for large (effort L) or sensitive issues (D-4): Opus, medium effort, higher ceiling. */
  plan_large: defineTask({
    description: 'Implementation plan of a large or sensitive validated issue (stronger model, higher ceiling).',
    promptVersion: 2,
    prompt: 'plan',
    variables: PLAN_VARIABLES,
    model: 'claude-opus-5-5',
    effort: 'medium',
    level: 'read',
    ceilingUsd: 5,
    maxTurns: 40,
    outputSchema: PLAN_OUTPUT_SCHEMA,
    askOperator: { maxQuestions: 3 },
  }),
} as const;

export type TaskId = keyof typeof TASKS;
export type TaskVariables<T extends TaskId> = (typeof TASKS)[T]['variables'][number];
/** The data a caller passes for task T: one string per declared variable. */
export type TaskData<T extends TaskId> = Record<TaskVariables<T>, string>;

export const TASK_IDS = Object.keys(TASKS) as TaskId[];

export function isTaskId(id: string): id is TaskId {
  return Object.hasOwn(TASKS, id);
}

/** Prompt folder of a task (its own id unless it shares another task's prompt). */
export function promptIdOf(id: TaskId): string {
  return (TASKS[id] as TaskDefinition).prompt ?? id;
}

/** Path of the prompt file of a task, relative to this folder. */
export function promptFile(id: string, version: number): URL {
  return new URL(`./${id}/v${version}.md`, import.meta.url);
}
