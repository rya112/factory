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
}

function defineTask<const V extends string>(t: TaskDefinition<V>): TaskDefinition<V> {
  return t;
}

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
} as const;

export type TaskId = keyof typeof TASKS;
export type TaskVariables<T extends TaskId> = (typeof TASKS)[T]['variables'][number];
/** The data a caller passes for task T: one string per declared variable. */
export type TaskData<T extends TaskId> = Record<TaskVariables<T>, string>;

export const TASK_IDS = Object.keys(TASKS) as TaskId[];

export function isTaskId(id: string): id is TaskId {
  return Object.hasOwn(TASKS, id);
}

/** Path of the prompt file of a task, relative to this folder. */
export function promptFile(id: string, version: number): URL {
  return new URL(`./${id}/v${version}.md`, import.meta.url);
}
