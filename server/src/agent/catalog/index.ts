// Task catalog (spec RNF2, RNF8; plan 002, RQ-2). Every use of AI is one entry here: id, versioned
// prompt, the data variables it receives, default model, tool level and limits. The gateway only
// accepts ids from this object (TaskId), so a task cannot be assembled at the call site.
//
// New task: add a folder with vN.md, an entry below and a test; see "Receita de task" in CLAUDE.md.

import type { Level } from '../permissions.ts';

export interface TaskDefinition<V extends string = string> {
  /** What the task is for (shown in the interface, "where AI is used"). */
  description: string;
  /** Version of the prompt in use; the prompt file is `<id>/v<version>.md`. */
  promptVersion: number;
  /** Names of the data blocks the caller must provide (exactly these). */
  variables: readonly V[];
  model: string;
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
