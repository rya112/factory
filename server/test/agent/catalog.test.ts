// RQ-2: every task of the catalog is complete and consistent.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { promptFile, promptIdOf, TASK_IDS, TASKS } from '../../src/agent/catalog/index.ts';
import { loadTemplate, templateVariables } from '../../src/agent/prompt.ts';

describe('RQ-2: task catalog', () => {
  test('the catalog is not empty and ids are kebab/snake lowercase', () => {
    assert.ok(TASK_IDS.length > 0);
    for (const id of TASK_IDS) assert.match(id, /^[a-z][a-z0-9_-]*$/);
  });

  for (const id of TASK_IDS) {
    const t = TASKS[id];
    describe(id, () => {
      test('prompt file of the current version exists', () => {
        assert.ok(Number.isInteger(t.promptVersion) && t.promptVersion >= 1);
        assert.ok(
          existsSync(fileURLToPath(promptFile(promptIdOf(id), t.promptVersion))),
          `missing ${promptIdOf(id)}/v${t.promptVersion}.md`,
        );
      });

      test('declared variables match the template exactly', () => {
        const used = templateVariables(loadTemplate(promptIdOf(id), t.promptVersion)).sort();
        assert.deepEqual(used, [...t.variables].sort());
        assert.equal(new Set(t.variables).size, t.variables.length, 'duplicate variable');
      });

      test('level, limits and model are valid', () => {
        assert.ok(['none', 'read', 'write'].includes(t.level));
        assert.ok(t.ceilingUsd > 0 && Number.isFinite(t.ceilingUsd));
        assert.ok(Number.isInteger(t.maxTurns) && t.maxTurns > 0);
        assert.match(t.model, /^claude-/);
        assert.ok(t.description.length > 10);
      });

      test('output schema compiles in strict mode and is a closed object', () => {
        const ajv = new Ajv({ strict: true });
        ajv.compile(t.outputSchema);
        assert.equal(t.outputSchema.type, 'object');
        assert.equal(t.outputSchema.additionalProperties, false);
      });

      test('ask_operator only where declared, with a small limit', () => {
        const ask = 'askOperator' in t ? t.askOperator : undefined;
        if (ask) {
          assert.ok(Number.isInteger(ask.maxQuestions) && ask.maxQuestions >= 1 && ask.maxQuestions <= 3);
          assert.equal(t.level, 'read', 'questions only in read tasks');
        }
      });
    });
  }
});
